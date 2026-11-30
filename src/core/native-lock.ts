import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let flockSync: (fd: number, flags: 'exnb' | 'un') => void;
try {
  ({ flockSync } = require('fs-ext-extra-prebuilt') as typeof import('fs-ext-extra-prebuilt'));
} catch (error) {
  throw new Error(
    `Cairn's workspace lock needs the prebuilt fs-ext binary for ${process.platform}-${process.arch} ` +
      `(Node ${process.version}, ABI ${process.versions.modules}). ` +
      `Install a supported Node version (20.19+, 22, or 24) on Linux glibc, macOS, or Windows. ` +
      `Original error: ${(error as Error).message}`,
  );
}

export { flockSync };
