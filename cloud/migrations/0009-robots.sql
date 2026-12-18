-- The console's Robots page reads robot.run spans per source (cloud/spans.ts robotRuns)
CREATE INDEX IF NOT EXISTS tin_spans_name_sname ON tin_spans (name, sname, start_us);
