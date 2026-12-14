const test = require('node:test');
const assert = require('node:assert/strict');
const { detectBuildProjects } = require('../out/projectBuild');

test('detects supported embedded build project files', () => {
    const detected = detectBuildProjects([
        'app/CMakeLists.txt',
        'firmware/GNUmakefile',
        'boards/platformio.ini',
        'zephyr/west.yml',
        'keil/board.uvprojx',
        'iar/board.ewp',
        'cube/.cproject',
        'src/main.c'
    ]);

    assert.deepEqual(detected.map(project => project.system), [
        'CMake',
        'GNU Make',
        'PlatformIO',
        'Zephyr (west)',
        'Keil MDK',
        'IAR EWARM',
        'Eclipse CDT'
    ]);
    assert.deepEqual(detected[4].files, ['keil/board.uvprojx']);
});

test('normalizes Windows paths, deduplicates entries, and ignores unknown files', () => {
    const detected = detectBuildProjects([
        'workspace\\Makefile',
        'workspace/Makefile',
        'workspace/src/main.c'
    ]);

    assert.deepEqual(detected, [{
        system: 'GNU Make',
        files: ['workspace/Makefile']
    }]);
    assert.deepEqual(detectBuildProjects(['workspace/Makefile.in']), []);
});
