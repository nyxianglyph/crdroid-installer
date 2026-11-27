/** Size of one stored file of a downloaded zip (see download.worker.ts). */
export const PART = 1024 * 1024 * 1024;
export const partName = (name: string, i: number) => `${name}.${i}`;
