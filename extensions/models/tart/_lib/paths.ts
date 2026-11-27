/**
 * Where the tart behaviors keep their files in the worker user's home.
 *
 * @module
 */

/** This extension's directory under Application Support. */
export function stateDir(home: string): string {
  return `${home}/Library/Application Support/dev.ehazlett.tart`;
}

/**
 * The directory earlier versions used. It is still read: a VM's plist and
 * log stay there until the VM is next started by a method.
 */
export function legacyStateDir(home: string): string {
  return `${home}/Library/Application Support/com.ehazlett.tart`;
}

/** Where a launchd job's output goes. */
export function logPath(home: string, job: string): string {
  return `${stateDir(home)}/logs/${job}.log`;
}

/** Where a launchd job's output went under earlier versions. */
export function legacyLogPath(home: string, job: string): string {
  return `${legacyStateDir(home)}/logs/${job}.log`;
}
