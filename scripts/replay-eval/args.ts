// Command-line flag parsing shared by the replay scripts (run.ts, extract-fixtures.ts).

/**
 * The value of `--name value` or `--name=value` in `argv`, or undefined when the flag is absent.
 * Throws when the flag is given without a value: at the end, followed by another flag, or as an
 * empty `--name=`. A swallowed flag ("--instance --yes" reading "--yes" as the instance) must
 * stop the script instead of running it with the wrong arguments.
 */
export function flagValue(argv: readonly string[], name: string): string | undefined {
    const flag = `--${name}`;
    const inline = argv.find((a) => a.startsWith(`${flag}=`));
    if (inline !== undefined) {
        const value = inline.slice(flag.length + 1);
        if (value === "") throw new Error(`${flag} needs a value`);
        return value;
    }
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const value = argv[i + 1];
    if (value === undefined || value === "") throw new Error(`${flag} needs a value`);
    if (value.startsWith("--")) throw new Error(`${flag} needs a value, got the flag "${value}"`);
    return value;
}
