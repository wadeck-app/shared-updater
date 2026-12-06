import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('../shared/fetch.js', () => ({ fetchLatestVersion: vi.fn() }));
vi.mock('../shared/npm.js', () => ({ execNpm: vi.fn(), USE_NPM_CLI: false }));

import { fetchLatestVersion } from '../shared/fetch.js';
import { runWithDaemon } from './with-daemon.js';
import { readState, stateFilePath, cacheFilePath, lockFilePath } from '../shared/state.js';
import { tryAcquireLock, releaseLock } from '../shared/lock.js';

const mockFetch = vi.mocked(fetchLatestVersion);

let configDir: string;

function writePortFile(port: number): void {
	writeFileSync(
		join(configDir, 'config.port'),
		JSON.stringify({ sdkVersion: 1, port, pid: process.pid, startedAt: new Date().toISOString() }),
	);
}

function writeHealthToken(token: string): void {
	writeFileSync(join(configDir, 'health_token'), token);
}

// The updater's only user-visible trace is its log file; a test asserting "it did nothing" has to
// read it, otherwise a silent early return looks identical to a deliberate, explained skip.
function readLog(dir: string): string {
	const today = new Date().toISOString().slice(0, 10);
	const logFile = join(dir, 'logs', `${today}.ndjson`);
	return existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
}

const TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeef';
const cfg = () => ({ pkgName: '@test/pkg', configDir, currentVersion: '1.0.0', strategy: 'with-daemon' as const });

beforeEach(() => {
	configDir = mkdtempSync(join(tmpdir(), 'shared-updater-wd2-'));
	mockFetch.mockReset();
	delete process.env['UPDATER_FORCE'];
});

afterEach(() => {
	rmSync(configDir, { recursive: true, force: true });
	delete process.env['UPDATER_FORCE'];
});

describe('with-daemon strategy', () => {
	it('does not signal an update to a version blocked by a rollback, and says why; a newer version goes through', async () => {
		writeFileSync(join(configDir, 'blocked-versions.json'), JSON.stringify({ versions: [{ version: '1.0.1', blockedAt: Date.UTC(2026, 11, 1), reason: 'rolled back to 1.0.0' }] }));
		mockFetch.mockReturnValue('1.0.1');

		await runWithDaemon(cfg());

		expect(readState(stateFilePath(configDir))).toBeNull();
		expect(readLog(configDir)).toContain('not updating to 1.0.1: blocked by a rollback');

		mockFetch.mockReturnValue('1.0.2');
		await runWithDaemon({ ...cfg(), skipThrottle: true });

		expect(readState(stateFilePath(configDir))?.targetVersion).toBe('1.0.2');
	});

	it('an explicit update with UPDATER_ALLOW_BLOCKED=1 installs the blocked version and says so', async () => {
		writeFileSync(join(configDir, 'blocked-versions.json'), JSON.stringify({ versions: [{ version: '1.0.1', blockedAt: 1 }] }));
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_FORCE'] = '1';
		process.env['UPDATER_ALLOW_BLOCKED'] = '1';
		try {
			await runWithDaemon(cfg());
		} finally {
			delete process.env['UPDATER_ALLOW_BLOCKED'];
		}

		expect(readState(stateFilePath(configDir))?.targetVersion).toBe('1.0.1');
		expect(readLog(configDir)).toContain('UPDATER_ALLOW_BLOCKED=1 was given');
	});

	it('UPDATER_ALLOW_BLOCKED=1 alone (no explicit update) does not lift the block', async () => {
		writeFileSync(join(configDir, 'blocked-versions.json'), JSON.stringify({ versions: [{ version: '1.0.1', blockedAt: 1 }] }));
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_ALLOW_BLOCKED'] = '1';
		try {
			await runWithDaemon(cfg());
		} finally {
			delete process.env['UPDATER_ALLOW_BLOCKED'];
		}

		expect(readState(stateFilePath(configDir))).toBeNull();
	});

	it('an unreadable blocklist skips the update loudly instead of ignoring the file', async () => {
		writeFileSync(join(configDir, 'blocked-versions.json'), '{nope');
		mockFetch.mockReturnValue('1.0.1');

		await runWithDaemon(cfg());

		expect(readState(stateFilePath(configDir))).toBeNull();
		expect(readLog(configDir)).toContain('blocked-versions.json is unreadable');
	});

	it('writes update-available state without POST /quit when no FORCE', async () => {
		mockFetch.mockReturnValue('1.0.1');

		await runWithDaemon(cfg());

		const state = readState(stateFilePath(configDir));
		expect(state?.status).toBe('update-available');
		expect(state?.targetVersion).toBe('1.0.1');
	});

	it('sends POST /quit with correct token when UPDATER_FORCE=1', async () => {
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_FORCE'] = '1';

		// Start mock health server
		let receivedAuth = '';
		const server = http.createServer((req, res) => {
			receivedAuth = req.headers['authorization'] ?? '';
			res.writeHead(200).end('{}');
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		writePortFile(port);
		writeHealthToken(TOKEN);

		try {
			await runWithDaemon(cfg());
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}

		expect(receivedAuth).toBe(`Bearer ${TOKEN}`);
		expect(readState(stateFilePath(configDir))?.status).toBe('update-available');
	});

	it('does not write state when already up to date', async () => {
		mockFetch.mockReturnValue('1.0.0');

		await runWithDaemon(cfg());

		expect(readState(stateFilePath(configDir))).toBeNull();
	});

	it('skips POST /quit when no port file and FORCE', async () => {
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_FORCE'] = '1';
		// no port file written

		await expect(runWithDaemon(cfg())).resolves.not.toThrow();
		// state is still written
		expect(readState(stateFilePath(configDir))?.status).toBe('update-available');
	});

	it('does not crash when port file exists but health_token missing', async () => {
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_FORCE'] = '1';
		writePortFile(9999);
		// no health_token file

		await expect(runWithDaemon(cfg())).resolves.not.toThrow();
	});

	it('does not crash when POST /quit times out (server never responds)', async () => {
		mockFetch.mockReturnValue('1.0.1');
		process.env['UPDATER_FORCE'] = '1';

		const server = http.createServer((_req, _res) => {
			// never respond — simulate hang
		});
		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const port = (server.address() as AddressInfo).port;
		writePortFile(port);
		writeHealthToken(TOKEN);

		// Replace fetch with a fast-failing mock to avoid real 5s wait
		vi.stubGlobal('fetch', () => Promise.reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })));

		try {
			await expect(runWithDaemon(cfg())).resolves.not.toThrow();
		} finally {
			vi.unstubAllGlobals();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it('skips version check when cache is fresh', async () => {
		const { writeCache } = await import('../shared/state.js');
		writeCache(cacheFilePath(configDir), { lastCheckedAt: Date.now(), latestVersion: '1.0.0' });

		await runWithDaemon(cfg());

		expect(mockFetch).not.toHaveBeenCalled();
		expect(readLog(configDir)).toContain('check skipped');
	});

	it('skipThrottle bypasses fresh cache, for a caller that already owns its own cadence', async () => {
		const { writeCache } = await import('../shared/state.js');
		writeCache(cacheFilePath(configDir), { lastCheckedAt: Date.now(), latestVersion: '1.0.0' });
		mockFetch.mockReturnValue('1.0.0');

		await runWithDaemon({ ...cfg(), skipThrottle: true });

		expect(mockFetch).toHaveBeenCalled();
	});

	it('second concurrent run is skipped (lock held)', async () => {
		mockFetch.mockReturnValue('1.0.1');
		tryAcquireLock(lockFilePath(configDir));
		try {
			await runWithDaemon(cfg());
			expect(mockFetch).not.toHaveBeenCalled();
		} finally {
			releaseLock(lockFilePath(configDir));
		}
	});

	it('skips entirely when autoUpdate: false in config', async () => {
		const { writeFileSync, mkdirSync } = await import('node:fs');
		mkdirSync(configDir, { recursive: true });
		writeFileSync(`${configDir}/config.yml`, 'autoUpdate: false\n');

		await runWithDaemon(cfg());

		expect(mockFetch).not.toHaveBeenCalled();
		expect(readState(stateFilePath(configDir))).toBeNull();
	});

	it('says so in the log when autoUpdate: false stops it, instead of returning silently', async () => {
		const { writeFileSync, mkdirSync } = await import('node:fs');
		mkdirSync(configDir, { recursive: true });
		writeFileSync(`${configDir}/config.yml`, 'autoUpdate: false\n');

		await runWithDaemon(cfg());

		expect(readLog(configDir)).toMatch(/autoUpdate: false/);
	});

	// autoUpdate: false means "do not update on your own", not "ignore what the user just asked for".
	// UPDATER_FORCE=1 is only ever set by an explicit `<cli> cli update`.
	it('still checks when forced explicitly, and records that it overrode autoUpdate: false', async () => {
		const { writeFileSync, mkdirSync } = await import('node:fs');
		mkdirSync(configDir, { recursive: true });
		writeFileSync(`${configDir}/config.yml`, 'autoUpdate: false\n');
		process.env['UPDATER_FORCE'] = '1';
		mockFetch.mockReturnValue('1.0.1');

		await runWithDaemon(cfg());

		expect(mockFetch).toHaveBeenCalled();
		expect(readState(stateFilePath(configDir))?.status).toBe('update-available');
		expect(readLog(configDir)).toMatch(/autoUpdate: false/);
	});
});
