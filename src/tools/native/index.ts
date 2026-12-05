/** Every native tool, grouped by domain. Order is the order the model sees them. */
import type { NativeTool } from "../types";
import { notesTools } from "./notes";
import { jobsTools } from "./jobs";
import { m365Tools } from "./m365";
import { researchTools } from "./research";
import { smartsheetTools } from "./smartsheet";
import { teamTools } from "./team";
import { boardsTools } from "./boards";
import { graphTools } from "./graph";

export const nativeTools: NativeTool[] = [
  ...notesTools,
  ...jobsTools,
  ...m365Tools,
  ...researchTools,
  ...smartsheetTools,
  ...teamTools,
  ...boardsTools,
  ...graphTools,
];

export const nativeToolsByName: ReadonlyMap<string, NativeTool> = new Map(
  nativeTools.map((tool) => [tool.definition.function.name, tool])
);

if (nativeToolsByName.size !== nativeTools.length) {
  throw new Error("Duplicate native tool name in src/tools/native");
}
