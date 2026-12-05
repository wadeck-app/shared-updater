// violations-suppress: ts/no-barrel-index published package API
export type { UpdaterConfig, WithDaemonConfig, WithoutDaemonConfig, UpdateConfig, UpdateState, UpdateCache, Strategy } from './types.js';
export { semverLte } from './shared/semver.js';
export { execNpm, runNpmAsync } from './shared/npm.js';
export { tryAcquireLock, releaseLock } from './shared/lock.js';
export { readState, writeState, readCache, writeCache, stateFilePath, cacheFilePath, lockFilePath } from './shared/state.js';
export { blockedVersionsFilePath, readBlockedVersions } from './shared/blocked.js';
export type { BlockedVersion } from './shared/blocked.js';
export { readUpdateConfig } from './shared/config.js';
export { appendLog } from './shared/log.js';
export { fetchLatestVersion } from './shared/fetch.js';
export { runWithoutDaemon } from './strategies/without-daemon.js';
export { runWithDaemon } from './strategies/with-daemon.js';

export async function runUpdater(cfg: import('./types.js').UpdaterConfig): Promise<void> {
	if (cfg.strategy === 'without-daemon') {
		const { runWithoutDaemon: run } = await import('./strategies/without-daemon.js');
		return run(cfg);
	}
	const { runWithDaemon: run } = await import('./strategies/with-daemon.js');
	return run(cfg);
}
export { verifyInstalled, findLeftoverTempDirs } from './shared/installed.js';
export type { InstalledCheck } from './shared/installed.js';
export { repairInterruptedInstall, ensureVersion, installGlobal, reapOrphanNpm } from './shared/recovery.js';
export { isPidAlive } from './shared/lock.js';
export { isProcessRunning, killProcessTree } from './shared/process.js';
