// `import "./other.tin"`: a program can span several files. This is the CLI's side of it: the files on disk, and
// `import "pkg/file"` from a package in tin.toml (see pkg.ts), named after the file. The joining itself is src/bundle.ts.

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { resolvePackageImport } from './pkg.ts'
import { bundleWith } from './bundle.ts'
import type { BundleHost, Segment } from './bundle.ts'

export type { Segment } from './bundle.ts'

const disk: BundleHost = {
  resolve,
  dirname,
  // relative to the working directory when it is inside it
  shown: (p) => {
    const r = relative(process.cwd(), p)
    return r && !r.startsWith('..') ? r : p
  },
  read: (p) => readFileSync(p, 'utf8'),
  packageImport: resolvePackageImport,
}

export function bundle(file: string, src: string): { src: string; segments: Segment[] } {
  return bundleWith(disk, file, src)
}
