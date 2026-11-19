/**
 * Where the tart behaviors keep their files in the worker user's home.
 *
 * @module
 */

/** This extension's directory under Application Support. */
export function stateDir(home: string): string {
  return `${home}/Library/Application Support/com.ehazlett.tart`;
}

/** Where a launchd job's output goes. */
export function logPath(home: string, job: string): string {
  return `${stateDir(home)}/logs/${job}.log`;
}
