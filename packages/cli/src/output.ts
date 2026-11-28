const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

function paint(code: string, text: string): string {
  return useColor ? `\u001b[${code}m${text}\u001b[0m` : text;
}

export const color = {
  dim: (text: string) => paint('2', text),
  bold: (text: string) => paint('1', text),
  green: (text: string) => paint('32', text),
  yellow: (text: string) => paint('33', text),
  red: (text: string) => paint('31', text),
  cyan: (text: string) => paint('36', text),
};

export function line(text = ''): void {
  process.stdout.write(`${text}\n`);
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function fail(message: string, code = 1): never {
  process.stderr.write(`${color.red('✖')} ${message}\n`);
  process.exit(code);
}

export function ok(message: string): void {
  process.stdout.write(`${color.green('✔')} ${message}\n`);
}

export function warn(message: string): void {
  process.stderr.write(`${color.yellow('!')} ${message}\n`);
}

export function table(headers: string[], rows: string[][], indent = ''): void {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map(row => (row[index] ?? '').length)));
  const render = (row: string[]): string =>
    indent + row.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ').trimEnd();
  line(color.dim(render(headers)));
  for (const row of rows) line(render(row));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}
