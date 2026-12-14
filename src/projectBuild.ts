export interface DetectedBuildProject {
    system: string;
    files: string[];
}

interface BuildProjectMatcher {
    system: string;
    matches(fileName: string): boolean;
}

const buildProjectMatchers: readonly BuildProjectMatcher[] = [
    { system: 'CMake', matches: fileName => fileName === 'cmakelists.txt' },
    {
        system: 'GNU Make',
        matches: fileName => fileName === 'gnumakefile' ||
            fileName === 'makefile' ||
            (fileName.startsWith('makefile.') && fileName !== 'makefile.in')
    },
    { system: 'PlatformIO', matches: fileName => fileName === 'platformio.ini' },
    { system: 'Zephyr (west)', matches: fileName => fileName === 'west.yml' },
    { system: 'Keil MDK', matches: fileName => fileName.endsWith('.uvprojx') },
    { system: 'IAR EWARM', matches: fileName => fileName.endsWith('.ewp') },
    { system: 'Eclipse CDT', matches: fileName => fileName === '.cproject' }
];

export function detectBuildProjects(files: readonly string[]): DetectedBuildProject[] {
    const detected = new Map<string, Set<string>>(
        buildProjectMatchers.map(({ system }) => [system, new Set<string>()])
    );

    for (const file of files) {
        const normalized = file.replace(/\\/g, '/');
        const fileName = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
        const matcher = buildProjectMatchers.find(candidate => candidate.matches(fileName));
        if (matcher) {
            detected.get(matcher.system)?.add(normalized);
        }
    }

    return [...detected.entries()]
        .filter((entry): entry is [string, Set<string>] => entry[1].size > 0)
        .map(([system, matches]) => ({ system, files: [...matches].sort() }));
}
