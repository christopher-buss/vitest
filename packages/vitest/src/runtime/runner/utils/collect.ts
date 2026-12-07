import type { ParsedStack } from '@vitest/utils'
import { parseStacktrace } from '@vitest/utils/source-map'

export function findTestFileStackTrace(
  testFilePath: string,
  error: Error,
): ParsedStack | undefined {
  return parseStack(error, []).find((stack) => stack.file === testFilePath)
}

/**
 * The location of the call that registered a test or suite, if the test file made the call itself.
 */
export function findRegistrationStackTrace(
  testFilePath: string,
  error: Error,
): ParsedStack | undefined {
  const caller = parseStack(error, undefined)[0]
  return caller?.file === testFilePath ? caller : undefined
}

function parseStack(
  error: Error,
  ignoreStackEntries: (string | RegExp)[] | undefined,
): ParsedStack[] {
  let stack: string | undefined
  try {
    stack = error.stack
  } catch {
    // accessing `.stack` runs `Error.prepareStackTrace`, which can throw
    // if the test froze `Object.prototype` (see vitest-dev/vscode#798)
    return []
  }
  if (!stack) {
    return []
  }
  return parseStacktrace(stack, { ignoreStackEntries })
}
