import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { appendLog } from './log.js';

/**
 * Versions the user rolled back from (`<cli> cli rollback`, written by shared-cli, which does not depend on this package: the file
 * name and shape are the contract). The updater never installs a blocked version; a newer one is installed as usual.
 */
export interface BlockedVersion {
	version: string;
	blockedAt: number;
	reason?: string;
}

export function blockedVersionsFilePath(configDir: string): string {
	return join(configDir, 'blocked-versions.json');
}

/** Throws on an unreadable or malformed file: ignoring it would silently reinstall the faulty version. */
export function readBlockedVersions(configDir: string): BlockedVersion[] {
	const file = blockedVersionsFilePath(configDir);
	if (!existsSync(file)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, 'utf8'));
	} catch (err) {
		throw new Error(`${file} is unreadable (${err instanceof Error ? err.message : String(err)}): fix or delete it`);
	}
	const list = (parsed as { versions?: unknown } | null)?.versions;
	if (!Array.isArray(list) || list.some(e => typeof (e as { version?: unknown })?.version !== 'string')) {
		throw new Error(`${file} is malformed: expected {"versions":[{"version":"x.y.z",...}]}; fix or delete it`);
	}
	return list as BlockedVersion[];
}

/** Returns the blocking entry when `version` must not be installed, or undefined. */
export function findBlockedVersion(configDir: string, version: string): BlockedVersion | undefined {
	return readBlockedVersions(configDir).find(e => e.version === version);
}

/**
 * True when the update to `latest` must be skipped. Says why in the log (never silent); an update the user asked for
 * (`force`) that does not happen sets a failing exit code. A broken blocklist also skips: better no update than the faulty version.
 */
export function skipBlockedVersion(configDir: string, pkgName: string, latest: string, force: boolean): boolean {
	let entry: BlockedVersion | undefined;
	try {
		entry = findBlockedVersion(configDir, latest);
	} catch (err) {
		appendLog(configDir, 'error', `${pkgName} not updating to ${latest}: ${err instanceof Error ? err.message : String(err)}`);
		if (force) process.exitCode = 1;
		return true;
	}
	if (!entry) return false;
	// `<cli> cli update --allow-blocked` (shared-cli sets UPDATER_ALLOW_BLOCKED=1 next to UPDATER_FORCE=1): the user asked for this very version.
	if (force && process.env['UPDATER_ALLOW_BLOCKED'] === '1') {
		appendLog(configDir, 'warn', `${pkgName} installing ${latest} although a rollback blocked it (${entry.reason ?? 'no reason recorded'}): UPDATER_ALLOW_BLOCKED=1 was given (cli update --allow-blocked)`);
		return false;
	}
	appendLog(
		configDir,
		'warn',
		`${pkgName} not updating to ${latest}: blocked by a rollback on ${new Date(entry.blockedAt).toISOString()}${entry.reason ? ` (${entry.reason})` : ''}; `
		+ `a newer version will be installed; to install this one anyway run the update with UPDATER_ALLOW_BLOCKED=1 in its environment, or '<cli> cli update --allow-blocked' for a CLI that declares that option (or remove it from ${blockedVersionsFilePath(configDir)})`,
	);
	if (force) process.exitCode = 1;
	return true;
}
