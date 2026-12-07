import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishLocal } from '../publish-local.mjs';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'canvas-publish-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'source');
    const copilotHome = join(root, 'home');
    mkdirSync(join(source, 'public'), { recursive: true });
    mkdirSync(join(source, 'vendor'));
    writeFileSync(join(source, 'extension.mjs'), 'new extension');
    writeFileSync(join(source, 'public', 'index.html'), 'new page');
    writeFileSync(join(source, 'vendor', 'viewer.mjs'), 'new bundle');
    return { source, copilotHome };
}

describe('publishing the canvas to the personal extensions directory', () => {
    it('installs the full extension in a fresh Copilot home', t => {
        const options = fixture(t);
        const { destination, backup } = publishLocal(options);
        assert.equal(destination, join(options.copilotHome, 'extensions', 'speckit-companion'));
        assert.equal(backup, undefined);
        assert.equal(readFileSync(join(destination, 'extension.mjs'), 'utf8'), 'new extension');
        assert.equal(readFileSync(join(destination, 'public', 'index.html'), 'utf8'), 'new page');
        assert.equal(readFileSync(join(destination, 'vendor', 'viewer.mjs'), 'utf8'), 'new bundle');
        assert.deepEqual(readdirSync(join(options.copilotHome, 'extensions')), ['speckit-companion']);
    });

    it('replaces stale files while backing up the installation and preserving user artifacts', t => {
        const options = fixture(t);
        const { destination } = publishLocal(options);
        writeFileSync(join(destination, 'extension.mjs'), 'local customization');
        writeFileSync(join(destination, 'retired.mjs'), 'retired module');
        mkdirSync(join(destination, 'artifacts'));
        writeFileSync(join(destination, 'artifacts', 'preferences.json'), '{"theme":"dark"}');
        const { backup } = publishLocal(options);
        assert.equal(readFileSync(join(destination, 'extension.mjs'), 'utf8'), 'new extension');
        assert.equal(existsSync(join(destination, 'retired.mjs')), false);
        assert.equal(readFileSync(join(destination, 'artifacts', 'preferences.json'), 'utf8'), '{"theme":"dark"}');
        assert.equal(readFileSync(join(backup, 'extension.mjs'), 'utf8'), 'local customization');
        assert.equal(readFileSync(join(backup, 'retired.mjs'), 'utf8'), 'retired module');
    });

    it('leaves the installed extension alone when the source is missing', t => {
        const options = fixture(t);
        const { destination } = publishLocal(options);
        rmSync(join(options.source, 'extension.mjs'));
        assert.throws(() => publishLocal(options), /ENOENT/);
        assert.equal(readFileSync(join(destination, 'extension.mjs'), 'utf8'), 'new extension');
        assert.equal(existsSync(join(options.copilotHome, 'extension-backups')), false);
    });

    it('refuses to replace a linked installation or publish over its own source', t => {
        const options = fixture(t);
        const extensions = join(options.copilotHome, 'extensions');
        mkdirSync(extensions, { recursive: true });
        symlinkSync(options.source, join(extensions, 'speckit-companion'), 'junction');
        assert.throws(() => publishLocal(options), /not a link or file/);
        assert.throws(() => publishLocal({ ...options, source: join(extensions, 'speckit-companion') }), /must not overlap/);
        assert.equal(readFileSync(join(options.source, 'extension.mjs'), 'utf8'), 'new extension');
    });
});
