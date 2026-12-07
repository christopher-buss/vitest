import type { PoolRunnerInitializer, TestUserConfig } from 'vitest/node'
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import MagicString from 'magic-string'
import { expect, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter, ts } from '#test-utils'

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
  const identities = (name: string, file: string) =>
    records[name]
      .filter((fn) => fn.file === `<root>/${file}`)
      .map((fn) => `${fn.declaration} ${fn.hash}`)
      .sort()
  return { ...result, records, declarations, identities }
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
        "basic.test.ts name -1829016955_0",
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
        "basic.test.ts name -1829016955_1",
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

function instrumented(
  file: string,
  original: string,
  header: string,
  counter: string,
  includeContent = true,
  counterAt = original.indexOf('{') + 1,
) {
  const code = new MagicString(original)
  code.prepend(header)
  code.appendLeft(counterAt, counter)
  const map = code.generateMap({ source: file, includeContent, hires: true })
  return `${code.toString()}\n//# sourceMappingURL=${map.toUrl()}`
}

const SUM = ts`
  export function sum(a: number, b: number): number {
    return [a, b].reduce((total, value) => total + value, 0)
  }
`

test('keys functions of a source-mapped module by their original source', async () => {
  const { stderr, identities } = await runWithExecutedFunctions({
    'plain.ts': SUM,
    'first.ts': instrumented(
      'first.ts',
      SUM,
      `function count(id: string) { return id }\n`,
      `count('1');`,
    ),
    'second.ts': instrumented(
      'second.ts',
      SUM,
      `function count(id: string) { return id }\nfunction unused() {}\n`,
      `count('7');`,
    ),
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { sum as plain } from './plain'
      import { sum as first } from './first'
      import { sum as second } from './second'

      test('sums', () => {
        expect(plain(1, 2) + first(1, 2) + second(1, 2)).toBe(9)
      })
    `,
  })

  expect(stderr).toBe('')
  expect(
    identities('sums', 'plain.ts')
      .map((fn) => fn.replace(/ \w+$/, ''))
      .sort(),
  ).toMatchInlineSnapshot(`
    [
      "",
      "function sum#0",
      "function sum#0 > arrow #0",
    ]
  `)
  expect(
    identities('sums', 'first.ts').filter((fn) => !fn.startsWith('function count#0 ')),
  ).toEqual(identities('sums', 'plain.ts'))
  expect(identities('sums', 'second.ts')).toEqual(identities('sums', 'first.ts'))
})

test('reads the original source from disk if the source map has no content', async () => {
  const { stderr, identities } = await runWithExecutedFunctions({
    'plain.ts': SUM,
    'original/sum.ts': SUM,
    'instrumented.ts': instrumented(
      'original/sum.ts',
      SUM,
      `function count(id: string) { return id }\n`,
      `count('1');`,
      false,
    ),
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { sum as plain } from './plain'
      import { sum as instrumented } from './instrumented'

      test('sums', () => {
        expect(plain(1, 2) + instrumented(1, 2)).toBe(6)
      })
    `,
  })

  expect(stderr).toBe('')
  expect(
    identities('sums', 'instrumented.ts').filter((fn) => !fn.startsWith('function count#0 ')),
  ).toEqual(identities('sums', 'plain.ts'))
})

test('keys functions by the evaluated code if the source map has several sources', async () => {
  const map = {
    version: 3,
    sources: ['first.ts', 'second.ts'],
    sourcesContent: ['export const one = 1', 'export function sum(a, b) { return a + b }'],
    mappings: 'AAAA;ACAA',
    names: [],
  }
  const { stderr, declarations } = await runWithExecutedFunctions({
    'joined.js': `export const one = 1\nexport function sum(a, b) { return a + b }\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { sum } from './joined'

      test('sums', () => {
        expect(sum(1, 2)).toBe(3)
      })
    `,
  })

  expect(stderr).toBe('')
  expect(declarations('sums', 'joined.js')).toMatchInlineSnapshot(`
    [
      "joined.js ",
      "joined.js function sum#0",
    ]
  `)
})

test('leaves the resolved import paths out of the hash', async () => {
  const structure = {
    'node_modules/dep/package.json': JSON.stringify({
      name: 'dep',
      type: 'module',
      exports: './index.js',
    }),
    'node_modules/dep/index.js': `export const dep = () => 1`,
    'setup.ts': ts`
      import { dep } from 'dep'
      export const value = dep()
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { value } from './setup'

      test('imports', () => {
        expect(value).toBe(1)
      })
    `,
  }
  const setupHash = async (config: TestUserConfig) => {
    const { stderr, records } = await runWithExecutedFunctions(structure, {
      server: { deps: { inline: ['dep'] } },
      ...config,
    })
    expect(stderr).toBe('')
    return records.imports.find((fn) => fn.file === '<root>/setup.ts' && fn.declaration === '')
      ?.hash
  }

  const inlined = await setupHash({})
  expect(inlined).toBeDefined()
  expect(
    await setupHash({ deps: { optimizer: { ssr: { enabled: true, include: ['dep'] } } } }),
  ).toBe(inlined)
})

test('leaves types out of the hash', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`export function outer(value: number): number { return value }`,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(
        new URL('./dep.ts', import.meta.url),
        'interface Unused {\n  value: string\n}\nexport function outer<T>(value: T | number): T | number {\n  return value\n}',
      )
      const second = await import('./dep.ts?second')

      test('calls both', () => {
        expect(first.outer(1) + second.outer(1)).toBe(2)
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

test('keeps stack trace locations in source-mapped modules', async () => {
  const original = ts`
    export function fail(): Error {
      return new Error('failed')
    }
  `
  const line = original.split('\n').findIndex((text) => text.includes('new Error'))
  const result = await runWithExecutedFunctions(
    {
      'fail.ts': instrumented(
        'fail.ts',
        original,
        `function count(id: string) { return id }\n\n`,
        `count('1');`,
      ),
      'basic.test.ts': ts`
        import { expect, inject, test } from 'vitest'
        import { fail } from './fail'

        test('throws', () => {
          expect(fail().stack!.split('\n')[1].match(/fail\.ts:(\d+:\d+)/)?.[1]).toBe(inject('location'))
        })
      `,
    },
    { provide: { location: `${line + 1}:${original.split('\n')[line].indexOf('new Error') + 1}` } },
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

test('leaves the names of tests and suites out of the hash of the code that registers them', async () => {
  const run = (rename: string) => {
    const template = `\`top${rename}\``
    return runWithExecutedFunctions({
      'basic.test.ts': ts`
        import { describe, expect, it, test } from 'vitest'

        describe('suite${rename}', () => {
          test('first${rename}', () => {
            expect(1).toBe(1)
          })
          test.skip('skipped${rename}', () => {})
          it.each([1])('each %i${rename}', () => {})
          test('kept', () => {})
        })
        test(${template}, () => {})
      `,
    })
  }
  const before = await run('')
  const after = await run(' renamed')

  expect(before.stderr).toBe('')
  expect(after.stderr).toBe('')
  const functions = (result: typeof before, name: string) =>
    result.identities(name, 'basic.test.ts').filter((fn) => !fn.startsWith('name '))
  expect(functions(after, 'suite renamed > kept')).toEqual(functions(before, 'suite > kept'))
  expect(functions(after, 'suite renamed > first renamed')).toEqual(
    functions(before, 'suite > first'),
  )
  expect(functions(after, 'top renamed')).toEqual(functions(before, 'top'))
})

test('records the name of a test and its suites', async () => {
  const { stderr, records } = await runWithExecutedFunctions({
    'basic.test.ts': ts`
      import { describe, expect, test } from 'vitest'

      describe('suite', () => {
        test('reads its name', ({ task }) => {
          expect(task.name).toBe('reads its name')
        })
        test('other', () => {})
      })
    `,
  })

  expect(stderr).toBe('')
  const names = (name: string) =>
    records[name].filter((fn) => fn.declaration.startsWith('name ')).map((fn) => fn.hash)
  const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')
  expect(names('suite > reads its name').sort()).toEqual(
    [sha1('0 suite'), sha1('0 reads its name')].sort(),
  )
  expect(names('suite > other').sort()).toEqual([sha1('0 suite'), sha1('0 other')].sort())
})

test('changes the record of a test when a sibling before it takes its name', async () => {
  const run = (first: string) =>
    runWithExecutedFunctions({
      'basic.test.ts': ts`
        import { describe, test } from 'vitest'

        describe('suite', () => {
          test('${first}', () => {})
          test('x', () => {})
        })
      `,
    })
  const before = await run('y')
  const after = await run('x')

  expect(before.stderr).toBe('')
  expect(after.stderr).toBe('')
  expect(after.identities('suite > x', 'basic.test.ts')).not.toEqual(
    before.identities('suite > x', 'basic.test.ts'),
  )
})

test.for([
  ['a method named test', (rename: string) => `fixture.test('data${rename}')`],
  ['a helper', (rename: string) => `check('from a helper${rename}')`],
  ['a helper from vi.defineHelper', (rename: string) => `defined('from a helper${rename}')`],
  ['a helper in a dist folder', (rename: string) => `fromDist('from a helper${rename}')`],
  ['a name that is not a literal', (rename: string) => `test('computed' + '${rename}', () => {})`],
  [
    'a template literal with an expression',
    (rename: string) => `test(\`computed \${${rename ? "'a'.slice(0)" : "'a'"}}\`, () => {})`,
  ],
] as const)('keeps the argument of %s in the hash', async ([, call]) => {
  const run = (rename: string) =>
    runWithExecutedFunctions({
      'helpers.ts': ts`
        import { test, vi } from 'vitest'
        export function check(name: string) {
          test(name, () => {})
        }
        export const defined = vi.defineHelper((name: string) => {
          test(name, () => {})
        })
      `,
      'packages/helpers/dist/index.ts': ts`
        import { test } from 'vitest'
        export function fromDist(name: string) {
          test(name, () => {})
        }
      `,
      'basic.test.ts': ts`
        import { describe, test } from 'vitest'
        import { check, defined } from './helpers'
        import { fromDist } from './packages/helpers/dist/index'

        const fixture = { test: (value: string) => value }

        describe('suite', () => {
          ${call(rename)}
          test('kept', () => {})
        })
      `,
    })
  const before = await run('')
  const after = await run(' renamed')

  expect(before.stderr).toBe('')
  expect(after.stderr).toBe('')
  const hash = (result: typeof before) =>
    result.records['suite > kept'].find(
      (fn) => fn.file === '<root>/basic.test.ts' && fn.declaration === 'arrow #0',
    )?.hash
  expect(hash(after)).not.toBe(hash(before))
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
          onTestRunEnd(testModules) {
            for (const testModule of testModules) {
              records.push(testModule.executedFunctions(), testModule.declaredFunctions())
            }
          },
        },
      ],
    },
  )

  expect(stderr).toBe('')
  expect(records).toEqual([[], [], []])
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

test('records which nested function is created at each position', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`
      export const verdicts = [function yes() { return 1 }, function no() { return 0 }]
      export const readers = {}
      { let n = 1; readers.first = function first() { return n } }
      { let n = 2; readers.second = function second() { return -n } }
    `,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(new URL('./dep.ts', import.meta.url), [
        'export const verdicts = [function no() { return 0 }, function yes() { return 1 }]',
        'export const readers = {}',
        '{ let n = 1; readers.second = function second() { return -n } }',
        '{ let n = 2; readers.first = function first() { return n } }',
      ].join('\n'))
      const second = await import('./dep.ts?second')

      test('calls the first of each', () => {
        expect(first.verdicts[0]() + first.readers.first()).toBe(2)
        expect(second.verdicts[0]() + second.readers.first()).toBe(2)
      })
    `,
  })

  expect(result.stderr).toBe('')
  expect(Object.values(result.testTree()['basic.test.ts'])).toEqual(['passed'])
  const hashes = (declaration: string) =>
    result.records['calls the first of each']
      .filter((fn) => fn.file === '<root>/dep.ts' && fn.declaration === declaration)
      .map((fn) => fn.hash)
  expect(new Set(hashes('')).size).toBe(2)
  expect(new Set(hashes('function first#0')).size).toBe(1)
})

test('records a function whose parameters throw before its body', async () => {
  const { stderr, declarations, testTree } = await runWithExecutedFunctions({
    'dep.ts': ts`
      export function fromDefault(value = fail()) { return value }
      export function* fromGenerator(value = fail()) { yield value }
      export function fromProperty({ value = fail() } = {}) { return value }
      export function fromElement([, value = fail()]) { return value }
      export function fromKey({ [fail()]: value }) { return value }
      export function fromRest(...[value = fail()]) { return value }
      export function named(callback = () => {}, Type = class {}) { return [callback.name, Type.name] }
      function fail() { throw new Error('missing') }
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import * as dep from './dep'

      test('throws in the parameters', () => {
        expect(() => dep.fromDefault()).toThrow('missing')
        expect(() => dep.fromGenerator()).toThrow('missing')
        expect(() => dep.fromProperty({})).toThrow('missing')
        expect(() => dep.fromElement([])).toThrow('missing')
        expect(() => dep.fromKey({})).toThrow('missing')
        expect(() => dep.fromRest()).toThrow('missing')
        expect(dep.named()).toEqual(['callback', 'Type'])
      })
    `,
  })

  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { 'throws in the parameters': 'passed' } })
  expect(declarations('throws in the parameters', 'dep.ts')).toMatchInlineSnapshot(`
    [
      "dep.ts ",
      "dep.ts function fail#0",
      "dep.ts function fromDefault#0",
      "dep.ts function fromElement#0",
      "dep.ts function fromGenerator#0",
      "dep.ts function fromKey#0",
      "dep.ts function fromProperty#0",
      "dep.ts function fromRest#0",
      "dep.ts function named#0",
    ]
  `)
})

test('keeps the parameters of each nested function in the hash of the function that creates it', async () => {
  const result = await runWithExecutedFunctions({
    'dep.ts': ts`export function make() { return function ({ value }) { return value } }`,
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./dep.ts')
      writeFileSync(new URL('./dep.ts', import.meta.url), 'export function make() { return function (value, other) { return value } }')
      const second = await import('./dep.ts?second')

      test('reads the length of both', () => {
        expect(first.make().length + second.make().length).toBe(3)
      })
    `,
  })

  expect(result.stderr).toBe('')
  expect(Object.values(result.testTree()['basic.test.ts'])).toEqual(['passed'])
  const hashes = result.records['reads the length of both']
    .filter((fn) => fn.declaration === 'function make#0')
    .map((fn) => fn.hash)
  expect(new Set(hashes).size).toBe(2)
})

test.for(['forks', 'vmThreads'] as const)('records a function read as text in %s', async (pool) => {
  const { stderr, declarations, testTree } = await runWithExecutedFunctions(
    {
      'dep.ts': ts`
        export function shown(value = 1) { return function nested() { return value } }
        export const curried = () => () => 1
        export function hidden() { return 2 }
      `,
      'basic.test.ts': ts`
        import { expect, test } from 'vitest'
        import { curried, shown } from './dep'

        test('reads a function as text', () => {
          expect(String(shown)).toBe('function shown(value = 1) {\n\treturn function nested() {\n\t\treturn value;\n\t};\n}')
          expect(String(curried)).toBe('() => () => 1')
          expect(String(Math.max)).toBe('function max() { [native code] }')
          expect(Function.prototype.toString.toString()).toBe('function toString() { [native code] }')
        })
      `,
    },
    { pool },
  )

  expect(stderr).toBe('')
  expect(testTree()).toEqual({ 'basic.test.ts': { 'reads a function as text': 'passed' } })
  expect(declarations('reads a function as text', 'dep.ts')).toMatchInlineSnapshot(`
    [
      "dep.ts ",
      "dep.ts arrow curried#0",
      "dep.ts arrow curried#0 > arrow #0",
      "dep.ts function shown#0",
      "dep.ts function shown#0 > function nested#0",
    ]
  `)
})

async function runWithModuleFunctions(
  structure: Parameters<typeof runInlineTests>[0],
  config: TestUserConfig = {},
) {
  const executed: string[] = []
  const executedByModule: Record<string, string[]> = {}
  const declaredByModule: Record<string, string[]> = {}
  const result = await runInlineTests(structure, {
    ...config,
    experimental: { recordExecutedFunctions: true },
    reporters: [
      {
        onTestRunEnd(testModules) {
          for (const testModule of testModules) {
            const root = testModule.project.config.root
            const label = (fn: { file: string; declaration: string }) =>
              `${fn.file.replace(`${root}/`, '')} ${fn.declaration}`
            executedByModule[testModule.relativeModuleId] = testModule
              .executedFunctions()
              .map(label)
              .sort()
            executed.push(...executedByModule[testModule.relativeModuleId])
            declaredByModule[testModule.relativeModuleId] = testModule
              .declaredFunctions()
              .map(label)
              .sort()
          }
        },
      },
    ],
  })
  return { ...result, executed: executed.sort(), executedByModule, declaredByModule }
}

test('records the functions a test module runs, also in suites whose tests are filtered out', async () => {
  const { stderr, executed } = await runWithModuleFunctions(
    {
      'helpers.ts': ts`
        export function collect() { return 1 }
        export function inHook() { return 2 }
        export function inTest() { return 3 }
        export function unused() { return 4 }
      `,
      'basic.test.ts': ts`
        import { beforeAll, describe, expect, test } from 'vitest'
        import { collect, inHook, inTest } from './helpers'

        beforeAll(() => {
          inHook()
        })

        describe('filtered', () => {
          collect()
          test('skipped by the filter', () => {})
        })

        test('selected', () => {
          expect(inTest()).toBe(3)
        })

        test('selected again', () => {
          expect(inTest()).toBe(3)
        })
      `,
    },
    { testNamePattern: 'selected' },
  )

  expect(stderr).toBe('')
  expect(executed.filter((fn) => fn.startsWith('helpers.ts'))).toMatchInlineSnapshot(`
    [
      "helpers.ts ",
      "helpers.ts function collect#0",
      "helpers.ts function inHook#0",
      "helpers.ts function inTest#0",
    ]
  `)
})

test('lists every function of the modules a test module evaluated', async () => {
  const { stderr, declaredByModule } = await runWithModuleFunctions({
    'helpers.ts': ts`
      export function used() { return 1 }
      export function unused() { return 2 }
    `,
    'lazy.ts': ts`export function lazy() { return 3 }`,
    'late.ts': ts`export function late() { return 5 }`,
    'never.ts': ts`export function never() { return 4 }`,
    'basic.test.ts': ts`
      import { afterAll, describe, expect, test } from 'vitest'
      import { used } from './helpers'

      afterAll(async () => {
        await import('./late')
      })

      describe('nested', () => {
        test('imports a module while it runs', async () => {
          const { lazy } = await import('./lazy')
          expect(used() + lazy()).toBe(4)
        })
      })
    `,
  })

  expect(stderr).toBe('')
  expect(declaredByModule['basic.test.ts'].filter((fn) => !fn.startsWith('basic.test.ts')))
    .toMatchInlineSnapshot(`
    [
      "helpers.ts ",
      "helpers.ts function unused#0",
      "helpers.ts function used#0",
      "late.ts ",
      "late.ts function late#0",
      "lazy.ts ",
      "lazy.ts function lazy#0",
    ]
  `)
})

test('lists only the modules each test module evaluated in a shared worker', async () => {
  const { declaredByModule } = await runWithModuleFunctions(
    {
      'first.ts': ts`export function first() { return 1 }`,
      'second.ts': ts`export function second() { return 2 }`,
      'third.ts': ts`export function third() { return 3 }`,
      'fourth.ts': ts`export function fourth() { return 4 }`,
      'a.test.ts': ts`
        import { expect, test } from 'vitest'
        import { first } from './first'
        test('first', () => expect(first()).toBe(1))
      `,
      'b.test.ts': ts`
        import { expect, test } from 'vitest'
        import { second } from './second'
        test('second', () => expect(second()).toBe(2))
      `,
      'c.test.ts': ts`
        import { third } from './third'
        third()
        throw new Error('fails at collection')
      `,
      'd.test.ts': ts`
        import { test } from 'vitest'
        import { fourth } from './fourth'
        test.skip('fourth', () => fourth())
      `,
    },
    { isolate: false, maxWorkers: 1 },
  )

  const helpers = (module: string) =>
    declaredByModule[module].filter((fn) => /^(first|second|third|fourth)\.ts/.test(fn))
  expect(helpers('a.test.ts')).toEqual(['first.ts ', 'first.ts function first#0'])
  expect(helpers('b.test.ts')).toEqual(['second.ts ', 'second.ts function second#0'])
  expect(helpers('c.test.ts')).toEqual(['third.ts ', 'third.ts function third#0'])
  expect(helpers('d.test.ts')).toEqual(['fourth.ts ', 'fourth.ts function fourth#0'])
})

test('records a change to a function that its source map places on another function', async () => {
  const outer = (step: number) => `export function outer(value) { return value + ${step} }`
  const lineStartMap = (code: string) => {
    const map = {
      version: 3,
      sources: ['sparse.js'],
      sourcesContent: [code],
      mappings: 'AAAA',
      names: [],
    }
    return `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`
  }
  const result = await runWithExecutedFunctions({
    'sparse.js': lineStartMap(outer(1)),
    'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./sparse.js')
      writeFileSync(new URL('./sparse.js', import.meta.url), ${JSON.stringify(lineStartMap(outer(2)))})
      const second = await import('./sparse.js?second')

      test('calls both', () => {
        expect(first.outer(1) + second.outer(1)).toBe(5)
      })
    `,
  })

  expect(result.stderr).toBe('')
  const hashes = result.records['calls both']
    .filter((fn) => fn.file === '<root>/sparse.js' && fn.declaration === 'function outer#0')
    .map((fn) => fn.hash)
  expect(new Set(hashes).size).toBe(2)
})

test('keeps decorator metadata of the evaluated code in the hash', async () => {
  const box = (type: string) =>
    `function track(target: object, key: string) {}\nexport class Box {\n  @track size: number = 0\n  @track resize(by: ${type}): void {}\n}\n`
  const result = await runWithExecutedFunctions(
    {
      'tsconfig.json': JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
      'box.ts': box('number'),
      'basic.test.ts': ts`
      import { writeFileSync } from 'node:fs'
      import { expect, test } from 'vitest'

      const first = await import('./box.ts')
      writeFileSync(new URL('./box.ts', import.meta.url), ${JSON.stringify(box('string'))})
      const second = await import('./box.ts?second')

      test('creates both', () => {
        expect(new first.Box().size + new second.Box().size).toBe(0)
      })
    `,
    },
    {
      $viteConfig: { oxc: { decorator: { legacy: true, emitDecoratorMetadata: true } } },
    },
  )

  expect(result.stderr).toBe('')
  const hashes = result.records['creates both']
    .filter((fn) => fn.file === '<root>/box.ts' && fn.declaration === '')
    .map((fn) => fn.hash)
  expect(hashes).toHaveLength(2)
})

test('matches a decorated method to its original method', async () => {
  const box = ts`
    function track(target: object, key: string) {}
    export class Box {
      @track resize(by: number): number { return by }
    }
  `
  const { stderr, identities } = await runWithExecutedFunctions(
    {
      'tsconfig.json': JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
      'plain.ts': box,
      'instrumented.ts': instrumented(
        'instrumented.ts',
        box,
        `function count(id: string) { return id }\n`,
        `count('1');`,
        true,
        box.indexOf('return by'),
      ),
      'basic.test.ts': ts`
        import { expect, test } from 'vitest'
        import { Box as Plain } from './plain'
        import { Box as Instrumented } from './instrumented'

        test('resizes', () => {
          expect(new Plain().resize(1) + new Instrumented().resize(1)).toBe(2)
        })
      `,
    },
    { $viteConfig: { oxc: { decorator: { legacy: true } } } },
  )

  expect(stderr).toBe('')
  expect(
    identities('resizes', 'instrumented.ts').filter((fn) => !fn.startsWith('function count#0 ')),
  ).toEqual(identities('resizes', 'plain.ts'))
})

test('keys a module that imports a dependency by its original source', async () => {
  const parse = ts`
    import * as dependency from 'cjs-dependency'
    export function parse(value: string): number { return dependency.size ? value.length : 0 }
  `
  const { stderr, identities } = await runWithExecutedFunctions(
    {
      'node_modules/cjs-dependency/package.json': JSON.stringify({
        name: 'cjs-dependency',
        main: 'index.js',
      }),
      'node_modules/cjs-dependency/index.js': 'exports.size = 1',
      'plain.ts': parse,
      'instrumented.ts': instrumented(
        'instrumented.ts',
        parse,
        `function count(id: string) { return id }\n`,
        `count('1');`,
      ),
      'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { parse as plain } from './plain'
      import { parse as instrumented } from './instrumented'

      test('parses', () => {
        expect(plain('ab') + instrumented('ab')).toBe(4)
      })
    `,
    },
    { deps: { optimizer: { ssr: { enabled: true, include: ['cjs-dependency'] } } } },
  )

  expect(stderr).toBe('')
  expect(
    identities('parses', 'instrumented.ts').filter((fn) => !fn.startsWith('function count#0 ')),
  ).toEqual(identities('parses', 'plain.ts'))
})

test('lists the name of every test and suite of a test module', async () => {
  const { stderr, declaredByModule, executed } = await runWithModuleFunctions(
    {
      'basic.test.ts': ts`
        import { describe, test } from 'vitest'

        describe('suite', () => {
          test('runs', () => {})
          test.skip('skipped', () => {})
        })
      `,
    },
    { testNamePattern: 'runs' },
  )

  expect(stderr).toBe('')
  const names = (list: string[]) => list.filter((fn) => fn.includes(' name '))
  expect(names(declaredByModule['basic.test.ts'])).toHaveLength(3)
  expect(names(executed)).toHaveLength(2)
})

test('reports the same hashes for the code that registers tests in a module and its tests', async () => {
  const declared: Record<string, string> = {}
  const executed: Record<string, string> = {}
  const locations: unknown[] = []
  const result = await runInlineTests(
    {
      'basic.test.ts': ts`
        import { describe, test } from 'vitest'

        describe('suite', () => {
          test('runs', () => {})
        })
      `,
    },
    {
      experimental: { recordExecutedFunctions: true },
      reporters: [
        {
          onTestRunEnd(testModules) {
            for (const testModule of testModules) {
              for (const fn of testModule.declaredFunctions()) {
                declared[fn.declaration] = fn.hash
              }
              for (const testCase of testModule.children.allTests()) {
                for (const fn of testCase.executedFunctions()) {
                  executed[fn.declaration] = fn.hash
                }
              }
              for (const suite of testModule.children.allSuites()) {
                locations.push(suite.location)
              }
            }
          },
        },
      ],
    },
  )

  expect(result.stderr).toBe('')
  expect(Object.keys(executed).length).toBeGreaterThan(0)
  for (const declaration of Object.keys(executed)) {
    expect(declared[declaration]).toBe(executed[declaration])
  }
  expect(locations).toEqual([undefined])
})

test('records every run of a pool worker that is reused across runs', async () => {
  const runs: string[][] = []
  let parked: Worker | undefined
  const reusingPool: PoolRunnerInitializer = {
    name: 'reusing',
    createPoolWorker: (options) => {
      let thread: Worker | undefined
      return {
        name: 'reusing',
        on: (event, callback) => thread!.on(event, callback),
        off: (event, callback) => thread!.off(event, callback),
        send: (message) => thread!.postMessage(message),
        deserialize: (data) => data,
        async start() {
          thread =
            parked ??
            new Worker(new URL('./runtime.js', `file://${options.project.config.root}/`), options)
          parked = undefined
        },
        async stop() {
          parked = thread
          parked?.unref()
        },
      }
    },
  }
  const { ctx, fs, stderr } = await runInlineTests(
    {
      'runtime.js': `
        import { parentPort } from 'node:worker_threads'
        import { init, runBaseTests, setupEnvironment } from 'vitest/worker'

        function listen() {
          init({
            post: (response) => parentPort.postMessage(response),
            on: (callback) => parentPort.on('message', callback),
            off: (callback) => parentPort.off('message', callback),
            teardown: () => {
              parentPort.removeAllListeners('message')
              listen()
            },
            runTests: (state, traces) => runBaseTests('run', state, traces),
            collectTests: (state, traces) => runBaseTests('collect', state, traces),
            setup: setupEnvironment,
          })
        }
        listen()
      `,
      'helper.ts': ts`export function helper() { return 1 }`,
      'basic.test.ts': ts`
        import { expect, test } from 'vitest'
        import { helper } from './helper'
        test('calls the helper', () => expect(helper()).toBe(1))
      `,
    },
    {
      pool: reusingPool,
      isolate: false,
      maxWorkers: 1,
      experimental: { recordExecutedFunctions: true },
      reporters: [
        {
          onTestRunEnd(testModules) {
            runs.push(
              testModules.flatMap((testModule) =>
                testModule
                  .executedFunctions()
                  .filter((fn) => fn.file.endsWith('helper.ts'))
                  .map((fn) => `helper.ts ${fn.declaration}`),
              ),
            )
          },
        },
      ],
    },
  )
  await ctx!.runTestSpecifications(ctx!.getModuleSpecifications(fs.resolveFile('basic.test.ts')))
  await parked?.terminate()

  expect(stderr).toBe('')
  expect(runs).toEqual([
    ['helper.ts ', 'helper.ts function helper#0'],
    ['helper.ts ', 'helper.ts function helper#0'],
  ])
})

test('records the loading of a module in each file that imports it in a shared worker', async () => {
  const testFile = (name: string) => ts`
    import { expect, test } from 'vitest'
    import { table } from './table'
    test('${name}', () => expect(table.size).toBe(2))
  `
  const structure = {
    'build.ts': ts`
      export function build(keys: string[]) { return new Set(keys) }
      export function unused() {}
    `,
    'table.ts': ts`
      import { build } from './build'
      export const table = build(['a', 'b'])
    `,
    'a.test.ts': testFile('first'),
    'b.test.ts': testFile('second'),
  }
  const config = { isolate: false, maxWorkers: 1 }
  const tests = await runWithExecutedFunctions(structure, config)
  const modules = await runWithModuleFunctions(structure, config)

  expect(tests.stderr).toBe('')
  const helpers = ['build.ts ', 'build.ts function build#0', 'table.ts ']
  expect(tests.declarations('first').filter((fn) => !fn.startsWith('a.test.ts'))).toEqual(helpers)
  expect(tests.declarations('second').filter((fn) => !fn.startsWith('b.test.ts'))).toEqual(helpers)
  const declared = (module: string) =>
    modules.declaredByModule[module].filter((fn) => !fn.includes('.test.ts'))
  const helperDeclarations = [...helpers.slice(0, 2), 'build.ts function unused#0', 'table.ts ']
  expect(declared('a.test.ts')).toEqual(helperDeclarations)
  expect(declared('b.test.ts')).toEqual(helperDeclarations)
})

test('gives a test module what earlier files ran in a worker that does not isolate modules', async () => {
  const { stderr, executedByModule } = await runWithModuleFunctions(
    {
      'cache.ts': ts`
        let cached: number | undefined
        export function compute() { return 42 }
        export function read() { return (cached ??= compute()) }
      `,
      'a.test.ts': ts`
        import { expect, test } from 'vitest'
        import { read } from './cache'
        test('first', () => expect(read()).toBe(42))
      `,
      'b.test.ts': ts`
        import { expect, test } from 'vitest'
        import { read } from './cache'
        test('second', () => expect(read()).toBe(42))
      `,
    },
    { isolate: false, maxWorkers: 1, sequence: { sequencer: StableTestFileOrderSorter } },
  )

  expect(stderr).toBe('')
  expect(executedByModule['b.test.ts'].filter((fn) => fn.startsWith('cache.ts'))).toEqual([
    'cache.ts ',
    'cache.ts function compute#0',
    'cache.ts function read#0',
  ])
})

test('records the work of tests that run at the same time in each of them', async () => {
  const result = await runWithExecutedFunctions({
    'helpers.ts': ts`
      export function late() { return 1 }
      export function early() { return 2 }
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { early, late } from './helpers'
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

      test.concurrent('slow', async () => {
        await sleep(50)
        expect(late()).toBe(1)
      })

      test.concurrent('fast', async () => {
        await sleep(10)
        expect(early()).toBe(2)
        await sleep(100)
      })

      test.concurrent('done', async () => {})
    `,
  })

  expect(result.stderr).toBe('')
  const both = ['helpers.ts ', 'helpers.ts function early#0', 'helpers.ts function late#0']
  expect(result.declarations('slow', 'helpers.ts')).toEqual(both)
  expect(result.declarations('fast', 'helpers.ts')).toEqual(both)
  expect(result.declarations('done', 'helpers.ts')).toEqual(['helpers.ts '])
})

test('records an async function or generator in the test where it resumes', async () => {
  const result = await runWithExecutedFunctions({
    'helpers.ts': ts`
      let resume = () => {}
      export function release() { resume() }
      export async function waiting() {
        await new Promise<void>((resolve) => { resume = resolve })
        return 1
      }
      await Promise.resolve()
      export async function* numbers() {
        yield 1
        yield 2
      }
      export async function total(source: AsyncIterable<number>) {
        let sum = 0
        outer: inner: for await (const value of source) if (value > 1) continue outer; else sum += value
        for await (const value of source) {
          sum += value
        }
        return sum
      }
      export const settled = async (promise: Promise<void>) => await promise
      export async function guarded(promise: Promise<void>) {
        try {
          await promise
        } catch {
          return 'caught'
        }
      }
      export async function first(source: AsyncIterable<number>) {
        found: {
          for await (const value of source) {
            break found
          }
        }
        return 'found'
      }
    `,
    'basic.test.ts': ts`
      import { expect, test } from 'vitest'
      import { first, guarded, numbers, release, settled, total, waiting } from './helpers'

      const generator = numbers()
      let pending: Promise<number>
      let counting: Promise<number>
      let feed = () => {}
      let fail = (_error: Error) => {}
      let close = () => {}
      let settle = () => {}
      let caught: Promise<string | undefined>
      let found: Promise<string>
      let done: Promise<void>

      async function* slowly() {
        yield 1
        await new Promise<void>((resolve) => { feed = resolve })
        yield 2
      }

      test('starts', async () => {
        await generator.next()
        pending = waiting()
        counting = total(slowly())
        caught = guarded(new Promise<void>((_resolve, reject) => { fail = reject }))
        found = first({
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ value: 1, done: false }),
            return: () => new Promise((resolve) => { close = () => resolve({ value: undefined, done: true }) }),
          }),
        })
        done = settled(new Promise<void>((resolve) => { settle = resolve }))
      })

      test('resumes', async () => {
        expect((await generator.next()).value).toBe(2)
        release()
        expect(await pending).toBe(1)
        feed()
        expect(await counting).toBe(1)
        fail(new Error('rejected'))
        expect(await caught).toBe('caught')
        close()
        expect(await found).toBe('found')
        settle()
        await done
      })
    `,
  })

  expect(result.stderr).toBe('')
  expect(result.declarations('resumes', 'helpers.ts')).toMatchInlineSnapshot(`
    [
      "helpers.ts ",
      "helpers.ts arrow settled#0",
      "helpers.ts function first#0",
      "helpers.ts function guarded#0",
      "helpers.ts function numbers#0",
      "helpers.ts function release#0",
      "helpers.ts function total#0",
      "helpers.ts function waiting#0",
    ]
  `)
})

test('records a function that a later test file reads with toString in a shared worker', async () => {
  const testFile = (name: string) => ts`
    import { expect, test } from 'vitest'
    import { shout } from './shout'
    test('${name}', () => expect(shout.toString()).toContain('toUpperCase'))
  `
  const result = await runWithExecutedFunctions(
    {
      'shout.ts': ts`export function shout(text: string) { return text.toUpperCase() }`,
      'a.test.ts': testFile('first'),
      'b.test.ts': testFile('second'),
    },
    { isolate: false, maxWorkers: 1 },
  )

  expect(result.stderr).toBe('')
  expect(result.declarations('first', 'shout.ts')).toEqual([
    'shout.ts ',
    'shout.ts function shout#0',
  ])
  expect(result.declarations('second', 'shout.ts')).toEqual([
    'shout.ts ',
    'shout.ts function shout#0',
  ])
})

test('forgets what earlier test files ran once the modules are reset', async () => {
  const { stderr, executedByModule } = await runWithModuleFunctions(
    {
      'helper.ts': ts`export function helper() { return 1 }`,
      'a.test.ts': ts`
        import { expect, test } from 'vitest'
        import { helper } from './helper'
        test('calls the helper', () => expect(helper()).toBe(1))
      `,
      'b.test.ts': ts`
        import { expect, test, vi } from 'vitest'
        vi.resetModules()
        test('resets', () => expect(1).toBe(1))
      `,
    },
    { isolate: false, maxWorkers: 1, sequence: { sequencer: StableTestFileOrderSorter } },
  )

  const helper = (module: string) =>
    executedByModule[module].filter((fn) => fn.startsWith('helper.ts'))
  expect(stderr).toBe('')
  expect(helper('a.test.ts')).toEqual(['helper.ts ', 'helper.ts function helper#0'])
  expect(helper('b.test.ts')).toEqual([])
})
