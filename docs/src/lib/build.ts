// What this build of the site was made from: the commit, the time, and the Tin version.
// Shown in the header and footer because every example and number on the site is produced by this exact commit.
import { execSync } from 'node:child_process'
import pkg from '../../../package.json'

const git = (cmd: string) => { try { return execSync(`git ${cmd}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch { return '' } }
export const version: string = pkg.version
export const sha = git('rev-parse --short HEAD') || 'unknown'
export const builtAt = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
