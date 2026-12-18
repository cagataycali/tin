// /bench/files.json exposes only the file lengths from the builds shown in the size view.
import { builds, filePrograms } from '../../lib/bench'

export const GET = () => Response.json({
  date: builds.date, machine: builds.machine, versions: builds.versions, method: builds.method.size,
  programs: filePrograms.map(({ name, run }) => ({
    name,
    bytes: Object.fromEntries(Object.entries(run).filter(([, stat]) => stat.fileBytes != null).map(([id, stat]) => [id, stat.fileBytes])),
  })),
})
