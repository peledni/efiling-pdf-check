export interface Finding {
  level: 'error' | 'warn' | 'info';
  code: string;
  message: string;
  fix: string;
}

/** "1 page", "3 pages" */
export const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** Up to three decimals, without trailing zeros. */
export const round = (n: number): number => Math.round(n * 1000) / 1000;

/** [1, 2, 3, 7] becomes "pages 1-3, 7". Long lists are cut. */
export function pageList(pages: number[]): string {
  const ranges: string[] = [];
  for (let i = 0; i < pages.length; ) {
    let j = i;
    while (pages[j + 1] === pages[j]! + 1) j++;
    ranges.push(i === j ? `${pages[i]}` : `${pages[i]}-${pages[j]}`);
    i = j + 1;
  }
  const shown = ranges.length > 8 ? `${ranges.slice(0, 8).join(', ')} and more` : ranges.join(', ');
  return `${pages.length === 1 ? 'page' : 'pages'} ${shown}`;
}

export function nameList(names: string[]): string {
  const unique = [...new Set(names)];
  return unique.length > 6 ? `${unique.slice(0, 6).join(', ')} and ${unique.length - 6} more` : unique.join(', ');
}

export function fileSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
