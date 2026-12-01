import type { ProjectLabel } from "@mike/contracts";
import type { Db } from "./projects.shared";

const MAX_LABELS = 100;
const MAX_VALUE_LENGTH = 120;
const LABEL_DIMENSION = /^[a-z][a-z0-9_]{0,39}$/;

export function normalizeProjectLabels(input: unknown):
  | { ok: true; labels: ProjectLabel[] }
  | { ok: false; kind: "validation"; detail: string } {
  if (!Array.isArray(input))
    return { ok: false, kind: "validation", detail: "Grouping labels must be an array." };
  if (input.length > MAX_LABELS)
    return { ok: false, kind: "validation", detail: "A project supports up to 100 grouping labels." };

  const labels = new Map<string, ProjectLabel>();
  for (const entry of input) {
    const { dimension, value } = (entry ?? {}) as Record<string, unknown>;
    if (typeof dimension !== "string" || !LABEL_DIMENSION.test(dimension))
      return { ok: false, kind: "validation", detail: "Choose a valid grouping label dimension." };
    const normalized = typeof value === "string" ? value.trim() : "";
    if (!normalized || Array.from(normalized).length > MAX_VALUE_LENGTH || normalized.includes("\0"))
      return { ok: false, kind: "validation", detail: "Enter a grouping label between 1 and 120 characters." };
    labels.set(JSON.stringify([dimension, normalized]), { dimension, value: normalized });
  }
  return { ok: true, labels: [...labels.values()] };
}

export async function loadProjectLabels(db: Db, projectId: string) {
  const { data, error } = await db.from("project_labels")
    .select("dimension,value")
    .eq("project_id", projectId)
    .order("dimension")
    .order("value");
  return { labels: (data ?? []) as ProjectLabel[], error };
}
