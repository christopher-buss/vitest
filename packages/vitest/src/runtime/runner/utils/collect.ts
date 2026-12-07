import type { ParsedStack } from '@vitest/utils'
import { notNullish } from '@vitest/utils/helpers'
import { parseSingleStack, parseStacktrace } from '@vitest/utils/source-map'

export function findTestFileStackTrace(
  testFilePath: string,
  error: Error,
): ParsedStack | undefined {
  const stack = readStack(error)
  return stack
    ? parseStacktrace(stack, { ignoreStackEntries: [] }).find(
        (frame) => frame.file === testFilePath,
      )
    : undefined
}

export function findRegistrationStackTrace(
  testFilePath: string,
  error: Error,
): ParsedStack | undefined {
  const frames = readStack(error)?.split('\n').map(parseSingleStack).filter(notNullish) ?? []
  const caller = frames.find((frame) => frame.file !== frames[0].file)
  return caller?.file === testFilePath ? caller : undefined
}

function readStack(error: Error): string | undefined {
  try {
    return error.stack
  } catch {
    // accessing `.stack` runs `Error.prepareStackTrace`, which can throw
    // if the test froze `Object.prototype` (see vitest-dev/vscode#798)
    return undefined
  }
}
