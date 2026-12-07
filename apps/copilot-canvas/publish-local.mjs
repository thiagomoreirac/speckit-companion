import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sourceDirectory = fileURLToPath(new URL('./com.github.copilot/extensions/speckit-companion/', import.meta.url));
const within = (base, target) => {
    const part = relative(base, target);
    return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

export function publishLocal({
    source = sourceDirectory,
    copilotHome = process.env.COPILOT_HOME || join(homedir(), '.copilot'),
} = {}) {
    source = resolve(source);
    const home = resolve(copilotHome);
    const extensions = join(home, 'extensions');
    const destination = join(extensions, 'speckit-companion');
    if (within(source, destination) || within(destination, source)) {
        throw new Error('The personal extension directory must not overlap the canvas source.');
    }
    if (!statSync(join(source, 'extension.mjs')).isFile()) {
        throw new Error('The canvas source must contain extension.mjs.');
    }
    let installed = false;
    try {
        const info = lstatSync(destination);
        if (info.isSymbolicLink() || !info.isDirectory()) {
            throw new Error(`The personal extension must be a regular directory, not a link or file: ${destination}`);
        }
        installed = true;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    mkdirSync(extensions, { recursive: true });
    const stage = mkdtempSync(join(extensions, '.speckit-companion-'));
    let backup;
    try {
        cpSync(source, stage, { recursive: true });
        const artifacts = join(destination, 'artifacts');
        if (installed && existsSync(artifacts)) {
            cpSync(artifacts, join(stage, 'artifacts'), { recursive: true });
        }
        if (installed) {
            const backups = join(home, 'extension-backups');
            mkdirSync(backups, { recursive: true });
            backup = join(mkdtempSync(join(backups, 'speckit-companion-')), 'previous');
            renameSync(destination, backup);
        }
        try {
            renameSync(stage, destination);
        } catch (error) {
            if (backup) renameSync(backup, destination);
            throw error;
        }
        return { destination, backup };
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    const { destination, backup } = publishLocal();
    console.log(`Published Companion canvas to ${destination}`);
    if (backup) console.log(`Previous installation saved at ${backup}`);
    console.log('Reload extensions in existing sessions, or start a new session. A project copy with the same name takes precedence.');
}
